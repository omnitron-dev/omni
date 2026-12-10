import { Worker } from 'node:worker_threads';
import type { ProcessOutputContext } from '@omnitron-dev/titan-pm';
import type { JournalItem, LogJournalStats } from './log-journal.js';
import type { LogRecord } from './log-line.js';
import type { LogManagerConfig } from './log-manager.js';

type Captured = JournalItem<{ app: string; record: LogRecord }>;
type Receipt = Pick<Captured, 'id' | 'digest'>;
export type OwnerLogRequest =
  | { action: 'open' | 'read' | 'close' }
  | { action: 'append'; app: string; line: string; context: ProcessOutputContext | undefined }
  | { action: 'ack'; records: Receipt[] };
export type OwnerLogReply =
  | { stats: LogJournalStats }
  | { id: number; records?: Captured[]; error?: string };

/** The owner serves sockets and supervises processes. Only this worker opens the capture journal. */
export class OwnerLogStore {
  private readonly worker: Worker;
  private readonly pending = new Map<number, {
    resolve(records?: Captured[]): void;
    reject(error: Error): void;
  }>();
  private sequence = 0;
  private latest!: LogJournalStats;
  private observedAt = 0;
  private failure?: Error;

  private constructor(config: LogManagerConfig) {
    this.worker = new Worker(new URL('./owner-log-worker.js', import.meta.url), {
      name: 'application-logs', workerData: config, execArgv: [],
    });
    this.worker.on('message', (reply: OwnerLogReply) => {
      if ('stats' in reply) {
        this.latest = reply.stats;
        this.observedAt = performance.now();
        return;
      }
      const call = this.pending.get(reply.id);
      if (!call) return;
      this.pending.delete(reply.id);
      if (reply.error !== undefined) call.reject(new Error(reply.error));
      else call.resolve(reply.records);
    });
    this.worker.on('error', error => this.fail(error instanceof Error ? error : Error(String(error))));
    this.worker.on('exit', code => this.fail(Error(`Application log worker exited (${code})`)));
  }

  static async open(config: LogManagerConfig): Promise<OwnerLogStore> {
    const store = new OwnerLogStore(config);
    try { await store.request({ action: 'open' }); }
    catch (error) { await store.worker.terminate(); throw error; }
    return store;
  }

  private fail(error: Error): void {
    this.failure ??= error;
    for (const call of this.pending.values()) call.reject(this.failure);
    this.pending.clear();
  }

  private request(request: OwnerLogRequest): Promise<Captured[] | undefined> {
    if (this.failure) return Promise.reject(this.failure);
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try { this.worker.postMessage({ id, request }); }
      catch (error) { this.pending.delete(id); reject(error); }
    });
  }

  async append(app: string, line: string, context?: ProcessOutputContext): Promise<void> {
    await this.request({ action: 'append', app, line, context });
  }
  async read(): Promise<Captured[]> {
    return (await this.request({ action: 'read' }))!;
  }
  async acknowledge(records: Receipt[]): Promise<void> {
    await this.request({ action: 'ack', records });
  }
  /** Inventory reads must still complete during a stalled commit. Expose the age as a log fault. */
  stats(): LogJournalStats {
    const error = this.failure?.message ?? (performance.now() - this.observedAt > 5000
      ? 'Application log journal has not reported its backlog in five seconds' : this.latest.error);
    return { ...this.latest, error };
  }
  async dispose(): Promise<void> {
    try { await this.request({ action: 'close' }); }
    finally { await this.worker.terminate(); }
  }
}
