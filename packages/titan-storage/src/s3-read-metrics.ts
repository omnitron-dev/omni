import { NodeHttpHandler } from '@smithy/node-http-handler';
import type { Agent, IncomingMessage } from 'node:http';

export interface S3ReadCounters {
  attempts: number;
  pending: number;
  /** Pending attempts still waiting for a socket, sampled from the HTTP agents. */
  queued: number;
  headers: number;
  headersMs: number;
  closed: number;
  closeMs: number;
  failed: number;
  aborted: number;
  retries: number;
}

type Operation = 'GET' | 'HEAD' | 'LIST';

export type S3ReadMetrics = Record<Operation, S3ReadCounters> & {
  pool: { active: number; idle: number; queued: number };
};

function counters(): S3ReadCounters {
  return { attempts: 0, pending: 0, queued: 0, headers: 0, headersMs: 0, closed: 0, closeMs: 0, failed: 0, aborted: 0, retries: 0 };
}

function readOperation(method: string, multipart: boolean, listing: boolean): Operation | undefined {
  if (method === 'HEAD') return 'HEAD';
  if (method !== 'GET' || multipart) return undefined;
  return listing ? 'LIST' : 'GET';
}

function count(entries: NodeJS.ReadOnlyDict<readonly unknown[]>) {
  let total = 0;
  for (const group of Object.values(entries)) total += group?.length ?? 0;
  return total;
}

// Measure at the transport. By the time ListObjectsV2 resolves, the SDK
// has already consumed the response and parsed its XML.
export class ReadHttpHandler extends NodeHttpHandler {
  private readonly reads = { GET: counters(), HEAD: counters(), LIST: counters() };

  constructor(private readonly agents: readonly Agent[], options: ConstructorParameters<typeof NodeHttpHandler>[0]) {
    super(options);
  }

  snapshot(): S3ReadMetrics {
    const pool = { active: 0, idle: 0, queued: 0 };
    const { GET, HEAD, LIST } = this.reads;
    const snapshot = { GET: { ...GET }, HEAD: { ...HEAD }, LIST: { ...LIST }, pool };
    for (const agent of this.agents) {
      pool.active += count(agent.sockets);
      pool.idle += count(agent.freeSockets);
      // Node can retain cancelled requests until the next socket is free.
      // Inspect only live waiters at sampling time, without retaining requests.
      for (const group of Object.values(agent.requests)) {
        for (const request of group ?? []) {
          if (request.destroyed) continue;
          pool.queued++;
          const start = request.method === 'GET' ? request.path.indexOf('?') : -1;
          const query = start < 0 ? undefined : new URLSearchParams(request.path.slice(start + 1));
          const op = readOperation(request.method, query?.has('uploadId') === true, query?.get('list-type') === '2');
          if (op) snapshot[op].queued++;
        }
      }
    }
    return snapshot;
  }

  recordRetries(operation: Operation, result: unknown) {
    const attempts = (result as { $metadata?: { attempts?: number } } | null)?.$metadata?.attempts;
    if (attempts !== undefined && Number.isSafeInteger(attempts) && attempts > 1) {
      this.reads[operation].retries += attempts - 1;
    }
  }

  override async handle(...args: Parameters<NodeHttpHandler['handle']>) {
    const { method, query } = args[0];
    // Exclude ListParts. Never retain request objects, paths or object keys.
    const op = readOperation(method, query?.['uploadId'] !== undefined, query?.['list-type'] === '2');
    if (!op) return super.handle(...args);
    const read = this.reads[op];

    const started = performance.now();
    read.attempts++;
    read.pending++;
    try {
      const result = await super.handle(...args);
      read.headers++;
      read.headersMs += performance.now() - started;
      if (result.response.statusCode >= 400) read.failed++;
      const body: IncomingMessage = result.response.body;
      const closed = () => {
        read.closed++;
        read.closeMs += performance.now() - started;
        if (!body.complete) read.aborted++;
      };
      if (body.closed) closed();
      else body.once('close', closed);
      return result;
    } catch (error) {
      read.failed++;
      throw error;
    } finally {
      read.pending--;
    }
  }
}
